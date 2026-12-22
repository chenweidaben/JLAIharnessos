# r81-C1 五态真浏览器回归 · 重跑运行记录（2026-12-22）

本文件记录本轮重跑**怎么跑的**（时间线、进程、环境变量开关、日志聚合），供复核。读数结论在五个 `state-*.json` 与 `state5-cross-check.json`；总索引是 `profile-page-browser-r81-rerun.json`。

被替代的旧证据：`reports/ci/browser-r81/`（12-16 采集，早于 `c0903fe5`），标注见该目录 `BASELINE-PRE-FIX.md`。

## 1. 代码基线

- 仓库 `D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`，HEAD `e8e96bbfe319f18955befd006f877725053b4b31`（干净树）。
- 唯一工作区改动在采集期间产生：`web/src/components/healthProfile/ProfileSourceTransportCard.tsx` 单行文案修复（见 `state-1b-normal-post-fix.json`）。

## 2. 进程与端口

| 段 | 进程 | 端口 | 日志 | 环境开关（差异部分） |
| --- | --- | --- | --- | --- |
| mock FHIR | `bun run scripts/ci/profileBrowserFhirMock.ts --port=18080 --log=<dir>\mock-requests.jsonl` | 18080 | mock.out/err.log、mock-requests.jsonl | 患者 P100001 / P-TZ001 / P-SLOW01（delay 30000ms）/ P-EMPTY1 |
| BFF a | `bun run src/bff/server.ts` | 8080 | bff-a.out/err.log | `MEDMUSE_PROFILE_PHI_NARROWING=off`、`PROFILE_READ_BREAKER=off`（读超时默认 3000ms） |
| BFF b | 同上 | 8080 | bff-b.out/err.log | `MEDMUSE_PROFILE_PHI_NARROWING=step-up-confirm` |
| BFF c | 同上 | 8080 | bff-c.out/err.log | `PROFILE_READ_BREAKER=on`、`PROFILE_READ_BREAKER_FAILURES=3`、`PROFILE_READ_BREAKER_COOLDOWN_MS=8000`、`PROFILE_READ_TIMEOUT_MS=1200` |
| BFF d | 同上 | 8080 | bff-d.out/err.log | 同 BFF a（post-fix 复采用） |
| vite dev | `bun x vite --host 127.0.0.1 --port 5173 --strictPort` | 5173 | vite.out/err.log | `VITE_PROXY_TARGET=http://127.0.0.1:8080`、`VITE_WS_PROXY_TARGET=ws://127.0.0.1:8080` |

四段 BFF 的共同环境：`DATABASE_URL=''`（显式空串，防 `.env` 回填成院内库）、`NODE_ENV=development`、`DEMO_MODE=1`、`AUDIT_STORE=memory`、`MEDMUSE_PROFILE_ACCESS_LOG=off`、`HEALTH_PROFILE_SOURCE=fhir-gateway`、`FHIR_GATEWAY_BASE_URL=http://127.0.0.1:18080`、`FHIR_GATEWAY_TOKEN=<≥16 位 loopback 测试令牌>`、`HTTP_PORT=8080`。

- 熔断阈值/冷却**只用环境变量覆盖**（3 与 8000ms），未改代码常量；`FAILURES_DEFAULT` 本就是 3，`COOLDOWN_MS_DEFAULT` 为 60000，本次缩短只为压缩演练时长。
- 每段切换都先 `taskkill /T /F` 旧 BFF、确认 8080 无监听，再起新进程，避免「旧进程仍在服务」的假象。

## 3. 时间线（CST）

| 时间 | 动作 |
| --- | --- |
| 15:06:23 | 起 mock（18080），`listening` 行入 jsonl |
| 15:06:49 | 起 BFF a（8080），`/health` 200 |
| 15:07:17 | 起 vite（5173），VITE v5.4.21 ready in 2232ms |
| 15:08:5x | 内置浏览器打开 `/patient-profile/P100001`：未登录 → 4 端点 401（BFF 日志 11 条 401，含两次挂载） |
| 15:09:0x | 页面「演示角色 → 管理员」真实点击 → `POST /api/v1/auth/demo-login` 200（18ms）→ 落地 `/dashboard` |
| 15:09:05 | state-1 采集：四端点 200，六维完整，transport 4/5392，metrics 3/50 |
| 15:10:44 | state-4（P-TZ001）采集：诊断「部分缺失」+ INVALID_FIELD |
| 15:11:29 | 切 BFF b（PHI step-up-confirm） |
| 15:11:55 | state-2 采集：四端点 403、data-reason=PERMISSION_DENIED、bodyInnerTextLen 1433 |
| 15:12:26 | 切 BFF c（熔断 on / 3 / 8000ms / 读超时 1200ms） |
| 15:13:17 | 3a：P-SLOW01 → 503 / 1225ms |
| 15:13:22 / 15:13:30 | 3b：点「重 试」→ 请求 2→3、traceId 变更 |
| 15:13:52 | 3c：同一页面脚本内连点两次（间隔 2.2s）捕获「画像读取熔断已打开（连续可用性失败 3 次）…」 |
| 15:14:11 | 3d：冷却 8s 后 P100001 四端点 200、六维完整、`breakerHalfOpenSuccess=1` |
| 15:16:5x | state-5：切到无 patientRef 的输入页壳挂载（不发起画像读）→ DOM ↔ /transport ↔ /metrics 逐字段相等（25 / 7 / 24264） |
| 15:18:08 | 切 BFF d（常规态），日志落盘 |
| 15:18:37 | state-1b：修复后复采，`行数上限 500` 不再带 `$` |

## 4. 日志聚合（可直接复核）

| 日志 | 请求条数 | 状态码分布 |
| --- | --- | --- |
| bff-a.out.log | 45 | 200×34、401×11 |
| bff-b.out.log | 13 | 403×12、200×1（health） |
| bff-c.out.log | 156 | 200×148、503×8（7 次读超时 + 1 次熔断开门） |
| bff-d.out.log | 14 | 200×14 |
| mock-requests.jsonl | 34 行（含 1 行 listening） | P100001×24、P-SLOW01×7、P-TZ001×2 |

- 403 段 mock 侧零请求：PHI 收窄在读前二次确认处拦下，**未触达 FHIR 网关**（与「不降级、不探测」口径一致）。
- 503 段每条都对应 mock 侧一次 P-SLOW01 请求（delay 30000ms 远大于 1200ms 读超时）。

## 5. 浏览器能力限制与替代断言

内置浏览器 BUA 视口恒 0x0：`screenshot()` 报 `BUA page viewport is unavailable`，按 AX index `click()` 与 `tab.url()` 报 `AhaBUA snapshot failed: 1`。

因此本轮全部断言走：

1. `tab.evaluate` 读**真实 DOM** 文本（`document.body.innerText`，`getBoundingClientRect()` 全零但文本可读）；
2. 页面内**派发真实 DOM 事件**（`pointerdown/mousedown/pointerup/mouseup/click`）驱动 AntD 按钮，React 真实 handler 执行，未直接调 store；
3. `performance.getEntriesByType('resource').responseStatus` 取**真实 HTTP 状态码**；
4. 页面内**真实 fetch**（带真实 Bearer JWT、`AbortSignal.timeout(8000)`）读同一端点做服务端对拍；
5. BFF / mock **落盘日志**做第三方旁证。

未使用任何前端 mock 数据、未篡改响应、未直连数据库。

## 6. 已知误差与解释（不藏）

1. **严格模式双挂载**：每次页面挂载会发两轮画像读（React 18 严格模式），日志与 `PerformanceResourceTiming` 里能看到成对请求；首轮 effect 的辅助端点请求会被 abort（`status=0`），这是客户端主动取消，BFF 侧无 4xx/5xx。
2. **计数器「一次滞后」**：页面三个计数端点只在挂载时取一次（`web/src/pages/patient-profile/index.tsx:65-92`，明确不轮询、不重算），所以带画像读的挂载里 DOM 会稳定比服务端少「最后一次在途读」。state-5 用「无 patientRef 的输入页壳」挂载（同一对卡片组件、零画像读）取得严格等号，并把这条机理写进证据。
3. **3c 的 8s 冷却节奏**：前两次重试恰好落在冷却结束后的半开探测上，表现为又一次 1200ms 超时而非 `BREAKER_OPEN`；第三次在同一页面脚本内连点两次才稳定捕获开门文案。属演练节奏，服务端 `breakerOpen/openedAt/openCount` 与客户端文案同源。
