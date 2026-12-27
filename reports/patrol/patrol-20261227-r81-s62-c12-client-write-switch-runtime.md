# r81/S62 第 12 批：统一请求层补齐非 JSON 能力 · `pages/admin` 字面量直连清零 · 写动作排演与回退开关 · 刷新按钮运行态取证 · 历史子页默认关闭

> 正文不复写过程读数（步数、pass/fail/blocked、耗时）——一律指向摘要 JSON；涉及文件数/用例数的判断，均在行内写明产出命令或证据文件。

## 0 本批六件事

1. **口径先修**：第 11 批「迁移了多少」出现 34/38、35/39、36 三个互斥数字，本批用两条命令重数并统一台账、基线 note、简报（`docs/ops/api-layer-consolidation-batch4-20261227.md` §1.1）。
2. **收掉 4 处残留**：`Migrations`（GET+POST）、`reports/Export`（Blob+响应头）不再「整文件跳过」，改为先给统一层补能力再迁移。
3. **写动作批次开局**：`Migrations` 增加 dry-run；写执行受 `ADMIN_WRITE_ACTIONS_ENABLED` 一行环境变量回退只读；`reports/Export` 增加只读口径块。
4. **dataMart 刷新运行态取证**：loopback 真 HTTP 逐 header 断言（Bearer + CSRF 双提交）+ jsdom 真 DOM 更新；做不到的那一步如实记 `NOT_EXECUTED`。
5. **趋势历史子页**：默认关闭的可回退开关，不替产品拍板。
6. **第三次预防**：文档里复述命令改用占位符，并把自检写进简报模板写作纪律。

## 1 口径修复：35 文件 / 39 调用点，带命令

- 命令与读数：见 `docs/ops/api-layer-consolidation-batch4-20261227.md` §1.1（`git show fc2e0966 --name-only` 得 36 行，含 1 个新增测试文件 → 35；`git show fc2e0966 --unified=0 … | Select-String '^-' | Select-String 'fetch\('` 得 39 条删除行）。
- 棘轮只降 38 是**口径差异不是错误**：39 条里 1 条是变量式 `fetch(url)`，不匹配棘轮的字面量正则。
- 已同步修改：`reports/ci/fetch-absolute-baseline.json` 第 11 批 note（并新增 `countCommand` 字段）、批次台账、第 11 批简报。提交 `fc2e0966` 的 message 本身写的就是 35/39，不需要改历史。

## 2 统一请求层补能力（先补能力，再迁移）

新增：`requestFile` / `getFile`（保留 `status` 与 `headers`、解析 `Content-Disposition`）、`requestText`、`requestStream`、`postRaw`（rawBody 直通）、`RequestOptions.headers` / `contentType`。错误语义与 JSON 路径同源（非 2xx 先取信封 `message`，401 清令牌跳登录），细节与逐能力表见 `docs/ops/api-layer-consolidation-batch5-20261227.md` §2。回归锁：`web/src/api/__tests__/client.transport.test.ts`。

## 3 `pages/admin` 字面量直连清零，豁免清单退役

- 棘轮实测 `1628 → 1622`（差额 -6），基线同步下调到 1622；**可判定豁免清单从 3 条降为 0 条**（命中 0、漂移 0），即不再有「长期挂着的豁免」。
- 清单清空是合法终态但**不许静默清空**：校验器新增 `EMPTY_WITHOUT_RETIREMENT`（空清单必须带退役时间/理由/存在的证据文件）与 `RETIREMENT_MISMATCH`（非空清单挂着退役说明）；原「真实清单非空」单测前提换成「为空必须带退役说明」并新增 3 条负向，反向约束净增。细则见台账 §7。
- `pages/admin` 字面量残留 **0**；`Backup`（Blob 导出 + rawBody 导入）与 `Import`（rawBody 透传）也一并迁走——它们此前被豁免的**技术理由**（统一层只会 `resp.json()`、发不了非 JSON body）在有 `requestFile` / `postRaw` 之后不成立。
- **遗留盲区如实登记**：`pages/admin` 下仍有 20 处**变量式** `fetch(url)`（`BudgetDeep`、`DigitalTwin`、`finance/Report`、`PerformanceDeep` 等），棘轮的正则扫不到，属已知盲区而非已迁移；下一批候选，需先把 URL 构造收敛到一处。`ApiDocs` 的 `/api/openapi.json` 不在 `/api/v1` 命名空间，未纳入。

## 4 写动作：dry-run + 可回退开关

- `POST /migrate/run` 支持 `{ "dryRun": true }`：只取待执行清单，返回 `{ dryRun, planned[], summary, message }`，**不调执行器、不写 `schema_migrations`、不登记失败**；缺省保持原行为（单测 `tests/unit/migrationDryRun.test.ts` 覆盖 dryRun 与缺省两条路径，含 401/403 守卫不进入装配）。
- 前端「演练（dry-run）」按钮 + 计划清单展示；「执行」按钮由 `ADMIN_WRITE_ACTIONS_ENABLED` 控制（单一来源 `web/src/config.ts`），`VITE_ADMIN_WRITE_ACTIONS=0` 即整体回退只读，只读面板与演练不受影响。
- `reports/Export` 增加「报表口径（只读）」块，读 BFF 既有 `GET /admin/reports/export/meta`，失败只提示不阻塞导出。

## 5 dataMart「刷新」按钮：运行态取证（含降级点）

证据：`reports/ci/datamart-refresh-runtime-20261227.json`，脚本 `scripts/ci/dataMartRefreshRuntimeCheck.ts`（可复跑）。断言口径 = 真 loopback HTTP + 真实 `tokenStorage` / `getCsrfToken` 读取链路（不直接塞头）：

- 逐 header：`POST`、`/api/v1/admin/data-mart/:name/refresh`、`Authorization: Bearer <token>`、`X-CSRF-Token` 与 Cookie 一致、`Content-Type: application/json`。
- 信封解包后 `rowCount` 旧值→新值；页面源码锚点确认走 `@/api/client` 的 `post`、无裸 `fetch(`。
- **降级点**：独立 Bun 进程无 React/antd 渲染环境，「DOM 里 rowCount 从旧值变新值」这一步在该脚本内记 `NOT_EXECUTED`；该步由 `web/src/pages/admin/dataMart/List/__tests__/refreshRuntime.test.tsx` 用 jsdom 真渲染 + 真 HTTP 覆盖（点击行内「刷新」→ 新值上屏、旧值消失、逐 header 断言）。**不写成浏览器全链路通过**。

## 6 趋势历史子页：默认关闭

现状先行（Read 实测）：`patient-profile/report-v2`（M208-C）与 `patient-profile-v3/report`（M255-C）**此前已无条件挂在路由里**，侧栏无入口、直链可达。本批把这两条收进 `web/src/router/trendHistoryRoutes.tsx`，由 `TREND_HISTORY_PAGES_ENABLED`（`web/src/config.ts` 单一来源）守卫，默认不挂、不占路由；开关打开才收录。测试用真实路由表 + `matchRoutes` 断言三条路径（默认 / 开启 / 显式关闭），不是只断言常量。

是否为「历史子页应挂回路由」仍属**产品待拍板**：本批只提供默认关闭的挂载点与可回退能力，不代替拍板。

## 7 第三次预防：命令字面量

`docs/ops/patrol-brief-template.md` 写作纪律新增第 6 条：文档里举例命令一律用占位符（`<host>` / `<user>` / `<db>`），不写能被第 15 条门禁识别的命令字面量；第 10、11 批各踩一次，第 12 批把自检写进模板而不是靠记忆。本批文档全部按占位符书写。

## 8 门禁与收口

机器写入的摘要区块见 `reports/patrol/patrol-20261227-r81-s62-c12-gate.md`；步数与 pass/fail/blocked 一律以该摘要 JSON 为准，本简报不重复抄写。阻塞项仍应只有 JDK21 两项（`java-monolith-it`、`monolith-mvn-test`）；`pg-integration`、`pytest`、`mvn-compile` 属真跑项。

## 9 待拍板（只记录，不代答）

1. `pages/admin/Logs`：修 `web/.gitignore` 的 `logs` 规则入档 vs 确认废弃删除（第 11 批已登记，未动）。
2. 趋势默认窗口粒度（现 3 窗 × 30 天常量）与历史子页是否挂回路由（本批给了默认关闭开关）。
3. 变量式 `fetch(url)` 20 处的收敛顺序（需先收 URL 构造）。
4. `java-monolith-it` / `monolith-mvn-test` 需 JDK21（本机不装 JDK、不改环境策略）。
5. 809 行测试写入处置 A/B/C。
