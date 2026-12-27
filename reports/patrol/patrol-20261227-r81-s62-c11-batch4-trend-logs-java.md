# r81/S62 第 11 批：第四批直连迁移（39 处）· 趋势卡片不依赖拍板的补强 · Logs 忽略页登记与守卫 · Java 兜底入 runbook

> 正文不复写过程读数（步数、pass/fail/blocked、耗时一律指向摘要 JSON）；少数必须写进正文的判断均标注出处。

## 0 本批四件事与收口口径

- **①第四批迁移**：继续把 `web/src/pages/admin` 的裸 `fetch` 迁到 `@/api/client`，棘轮基线在 1666 基础上再降。
- **②趋势卡片**：只做不依赖产品拍板的部分（取数、空态、错误态、加载态、a11y），默认窗口粒度收成一个可配置常量 + TODO。
- **③Logs 页**：不擅自改 `web/.gitignore`，只在台账登记「存在但未入库、无路由引用」，并加守卫用例防止以后被误挂路由造成 404。
- **④Java 兜底**：把 monolith 侧 Cookie 会话兜底的结论沉淀进 runbook，并明确 JDK17 环境下两步集成批次属**环境受限项**。

收口口径：`gate:all --keep-going`（fail=0，blocked 仅环境项）→ closure 档（不带 `--no-remote`，含远端比对）GREEN → 双远端 push → ls-remote 三端实测一致。

## 1 ①第四批迁移：35 文件 / 39 调用点，基线 1666 → 1628

逐文件清单、相对路径与泛型、5 条行为差异、保留点原因、`dataMart/List` 写动作修正专节全部在 `docs/ops/api-layer-consolidation-batch4-20261227.md`，此处只写结论与判据：

- **规模**：35 个文件（均在 `web/src/pages/admin`，全部受版本管理）、39 个调用点，其中 38 处是棘轮可识别的字面量/模板串、1 处是变量式调用（不计入棘轮）。分四组并行迁移后由本人统一收口。**这两个数由 `git show fc2e0966 --name-only --pretty=format: | Select-String '^web/src/'`（36 行含 1 个新增测试文件 → 35）与 `git show fc2e0966 --unified=0 --pretty=format: -- 'web/src/**' | Select-String '^-' | Select-String 'fetch\(' | Measure-Object`（39 条删除行、新增 0）产出，第 12 批复核后统一口径，此前的「34 文件 / 38 调用点」写法已作废**。
- **棘轮读数**：`bun run scripts/ci/legacyApiPrefixCodemod.ts --gate` → `fetch 绝对路径=1628`，基线同步下调到 1628、**差额 0**、`PASS`；豁免清单 3 条 / 命中 3 / 漂移 0。基线文件 `reports/ci/fetch-absolute-baseline.json` 的 `history` 追加本批条目、`evidence.batch4MigrationDoc` 指向本批台账。
- **web tsc**：`node ..\node_modules\typescript\bin\tsc --noEmit` → exit 0。
- **保留点（6 处，逐条写了原因，不做半迁移）**：`Backup` 2（Blob 导出 + rawBody 导入，已豁免）、`Import` 1（rawBody，已豁免）、`Migrations` 2（POST 触发迁移执行 + 状态读取）、`reports/Export` 1（Blob + 响应头计数用于下载）。
- **一处写动作修正**：`dataMart/List` 的「刷新」原本是裸 `POST`（无鉴权头、无 CSRF 头），本批改走统一层 `post`，并在台账单列专节说明这是**修正**而非等价迁移；该按钮的运行态点击验收需要 BFF + 登录态，**本批不写成通过**。

## 2 ②趋势卡片：只做不依赖拍板的部分

- **默认窗口粒度收口**：新增 `web/src/components/healthProfile/trendWindowPolicy.ts`，冻结常量 `TREND_DEFAULT_WINDOW_POLICY = { windows: 3, stepDays: 30 }` + `resolveTrendWindowPolicy`。非法值**不夹取、不回退**，返回 `WINDOWS_INVALID` / `STEP_DAYS_INVALID`；文件里带 TODO 标注「待产品拍板」。`patient-profile/index.tsx` 删掉本地常量改调该配置点，配置非法时**不发请求**并落显式失败态。
- **卡片补强**：`ProvenanceTrendCard` 补「0 窗口空态」（`profile-trend-empty`）、「声明窗口数 ≠ 系列长度」提示（`profile-trend-series-mismatch`）、以及 a11y（region + `aria-busy`、加载 `role=status`、失败 `role=alert`、逐窗 `aria-label`）。
- **测试**：`trendWindowPolicy.test.ts` 15 例（默认值 / 覆盖 / 5 类非法值 × 2 入口 / 双非法 / 默认值不被改写）+ `ProvenanceTrendCard.test.tsx` 新增 4 例。`bun x vitest run src/pages/patient-profile src/components/healthProfile` → **9 文件 132 例全绿**。
- **没有代答的两项**：默认窗口粒度（现为 3 窗 × 30 天的可回退默认值）、未挂载历史子页是否挂回路由——仍留在待拍板清单。

## 3 ③Logs 忽略页：登记 + 守卫用例，不动 ignore 规则

`web/src/pages/admin/Logs/index.tsx` 因 `web/.gitignore` 的 `logs` 规则（Windows 大小写不敏感）**始终未入库**，且当前无路由/import 引用。本批按用户口径**不修改 `web/.gitignore`**，只做两件事：

1. 在 `docs/ops/api-layer-consolidation-batch3-20261225.md` §5 补记「存在但未入库、无路由引用」的登记，写清它对棘轮读数的影响来源；
2. 新增 `web/src/pages/admin/__tests__/logsPageIsolation.test.ts`，3 条断言守卫：该页不得被任何路由表引用、不得被任何模块 import，且带反证（构造一条引用后必须判红）。`bun x vitest run` → 3 passed。

是否修 ignore 规则把该页正式入库、或确认废弃删除，仍属**待拍板**，本批不代答。

## 4 ④Java monolith Cookie 兜底：结论入 runbook + 受限项标注

`docs/ops/env-unblock-runbook.md` 新增 **§1.5**：把两侧实验（BFF 侧裸带 Cookie 与完全裸请求判定一致；monolith 侧无状态、无会话创建策略、零 Cookie 读取）合成一条结论——**不存在靠后端会话兜底的省事路线**，并写明：

- 实验命令、7 条静态断言、负样本 7/7 判红的可复跑路径；
- 运行态 `NOT_EXECUTED` 的盲区（本机 JDK17、monolith 要求 JDK21），以及 JDK21 到位后要补的三条 MockMvc 断言；
- **JDK17 环境下的判定口径**：`java-monolith-it` / `monolith-mvn-test` 记「允许写环境受限」，**禁止**写成通过、跳过或已验证。

§2 的现状描述同时更正为「实例没起 + `plpgsql` 首载偶发拦截」，A/B/C 三条历史恢复路径标注为历史记录、当前不需执行。

## 5 门禁与收口

**首次全量门禁是红的，红档保留**：`reports/gate-runs/gate-all-20261227-0758.json`，fail=2，红项 `gate-15` 与 `unit-full`，同一根因——本批新写的进度台账里**复述**上一批事故时写出了缺 `-U` 的客户端命令字面量，被第 15 条门禁扫出 1 处违规，并连带两条真仓扫面用例失败（扫描面 3406 文件）。改法：把那句改成不含命令字面量的表述，**不动门禁、不动断言**；改后 `pgClientTarget --gate` 违规 0 PASS，`pgClientTarget.test.ts` + `pgClientTargetGate.test.ts` → 26 pass / 0 fail。这与上一批「runbook 里写命令缺 -U」是同一类踩坑，**第二次**，已写进台账当反面清单。

**干净树上重跑**：`PASS`，摘要 `reports/gate-runs/gate-all-20261227-0814.json`（`ok=true`、`dirty=false`、`head=5b3819d1`），步数与 pass/fail/blocked 读数一律以该摘要为准；机器写入的摘要区块见 `reports/patrol/patrol-20261227-r81-s62-c11-2.md`。

**阻塞与红分开写**：本批 **fail=0**；未跑两项仍是 `java-monolith-it`、`monolith-mvn-test`，原因唯一且同一：本机无 JDK21。`pg-integration`、`pytest`、`mvn-compile` 本批都是**真跑真过**，没有算成环境阻塞。

**推送与三端**：提交区间与三端 SHA 实测见 `docs/ops/patrol-progress.md` 第 11 批行与 `reports/ci/three-end-sha-20261227-c11.json`。

## 6 待拍板（本批只记录，不代答）

1. `pages/admin/Logs`：修 `web/.gitignore` 的 `logs` 规则入档 vs 确认废弃删除。
2. 趋势默认窗口粒度（现 3 窗 × 30 天常量）、未挂载历史子页是否挂回路由。
3. `Migrations`（POST 触发迁移执行）与 `reports/Export`（Blob + 响应头）是否开写路径/二进制专项批次。
4. `dataMart/List` 刷新按钮改走统一层后的运行态验收由哪批做（需 BFF + 登录态）。
5. `java-monolith-it` / `monolith-mvn-test` 需 JDK21（本机不装 JDK、不改环境策略）。
6. 809 行测试写入处置 A/B/C。
