# RUNLOG · report-v2 与 patient-profile-v3 双前缀修复的真浏览器回归（2026-12-22 17:08–17:12 CST）

## 1. 为什么要重跑

两页此前把完整路径 `/api/v1/xxx` 传给请求层：`report-v2` 走 fetch 层（`@/api/client` 的 `buildUrl`），`patient-profile-v3/report` 走 axios 层（`@/services/request` 的拦截器）。两层都在拼 base，于是同一规则存在两份实现（slice / 正则），任一层改动都可能让缺陷从另一层复现。本轮把规则收敛到唯一实现 `web/src/api/apiPath.ts`，并把两页字面量改为资源路径。**页面级修复必须用真浏览器验证，单测只证明函数与字面量，不证明浏览器实际发出的 URL。**

## 2. 拓扑与环境

| 段 | 命令 | 端口 | 日志 | 关键环境 |
| --- | --- | --- | --- | --- |
| BFF | `bun run src/bff/server.ts` | 8080 | `bff.out.log`（18 行）、`bff.err.log`（空） | `DATABASE_URL=''`、`DEMO_MODE=1`、`AUDIT_STORE=memory`、`MEDMUSE_PROFILE_ACCESS_LOG=off`，REDIS/LLM/HIS/EMR/LIS/PACS 全置空 |
| vite dev | `bun x vite --host 127.0.0.1 --port 5173 --strictPort` | 5173 | `vite.out.log`、`vite.err.log`（空） | `VITE_PROXY_TARGET=http://127.0.0.1:8080`、`VITE_WS_PROXY_TARGET=ws://127.0.0.1:8080` |
| 浏览器 | 内置浏览器 `bib` | — | 页面内 `tab.evaluate` 读数 | 视口 0x0 |

BFF 启动日志确认 `DEMO_MODE=ON (内存演示数据，不连 PG)`、`audit backfill done: filled=0 total=0`，即全程零 PG 连接、零院内库写入。

## 3. 时间线

| 时刻（CST） | 事件 |
| --- | --- |
| 17:08:08 | BFF 起，8080 监听 |
| 17:08:23 | vite 起，`ready in 975 ms`，5173 监听 |
| 17:08:40 | 打开 `/login`；首屏 vite 冷编译，root 一度为空（486 字符外壳），12 秒后完成 |
| 17:09:05 | 页面内派发 pointer/mouse 事件切「演示角色」页签 → 点「管理员」→ app 自身 `demoLogin` 落地 `/dashboard`，`jianlan:auth_tokens` 存在 |
| 17:09:2x | 直达 `/patient-profile/report-v2`，采集资源清单 + DOM 读数 |
| 17:09:5x | 直达 `/patient-profile-v3/report`，采集同上 |
| 17:10:06 | 反证：同会话内对两条双前缀路径发真实 fetch，均 404 |
| 17:10:16 | 证据落盘完成 |

## 4. 读数与对拍

| 页面 | 浏览器实际请求（resource 条目） | BFF 访问日志 | DOM |
| --- | --- | --- | --- |
| `report-v2` | `/api/v1/patient-profile/report-v2` ×2（dev StrictMode 双挂载） | 200 3ms、200 1ms | 四张统计卡 500,000 / 3,000 / 100,000 / 500，表格 3 行，无错误条 |
| `patient-profile-v3/report` | `/api/v1/patient-profile-v3/report` ×2（同因） | 200 8ms、200 1ms | 四张统计卡 100,000 / 20,000 / 5,000 / 90%，表格 4 行 |

反证：`/api/v1/api/v1/patient-profile/report-v2` 与 `/api/v1/api/v1/patient-profile-v3/report` 均返回 `404 code=40400「路由不存在」`；BFF 日志中双前缀命中计数恰为这 2 条，无第三条。

鉴权旁证：页面内裸 `fetch('/api/v1/patient-profile/report-v2')` 未带 Bearer 时返回 `401 code=40100`，证明该路由存在且需鉴权（若双前缀，应如反证一样 404）。

## 5. 已知误差与限制（不藏）

1. **dev 下每页两次请求**：React StrictMode 双挂载所致，生产构建只发一次；与双前缀无关，未做任何掩饰性过滤。
2. **视口 0x0**：`screenshot`、AX 点击、`tab.url()` 均不可用，替代判据为「页面内资源清单 + DOM 读数 + 服务端访问日志」三方对拍；页面文字的可见性由 DOM 读数直接给出。
3. **只覆盖正常数据态**：两页本轮未改空态/异常态逻辑，故不作为本次判据；未跑的单测之外场景一律不写成通过。
4. 两页均依赖懒加载 chunk；首屏冷编译期曾出现 root 空壳，属 vite 首次编译延迟，非白屏缺陷（12 秒后渲染完整）。
