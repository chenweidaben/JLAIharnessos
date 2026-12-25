# Java monolith 侧「Cookie / 会话兜底」可判定实验（r81/S62 第 10 批 · 2026-12-25）

## 1 为什么要做这个实验

第 9 批用同源静态反代 + 演示 BFF 证了 **BFF（TS 侧）不存在 Cookie 会话兜底**：
带 Cookie 的裸请求与完全裸请求判定一致，管理端点一律要求显式 `Bearer`。
但那条结论**只覆盖 BFF**。Java monolith（`services-java/jlmedaios-monolith`，Spring Boot 3.5.3）
是另一套鉴权栈，它的兜底可能性没有被验证过，第 9 批的简报里也如实写了「未验证」。

本轮的判据不是"看看代码感觉没有"，而是：**兜底只可能来自三处可枚举的代码事实**——
① 会话策略（是否 STATELESS）；② 认证装配点（`setAuthentication` 处拿什么当凭据）；
③ Cookie / 会话读取点（`getCookies()` / `JSESSIONID` / `getSession()` / `HttpSession`）。
三处都被断言覆盖，并且这些断言必须能被**负样本判红**，否则就是空转。

## 2 怎么跑（可复现命令）

```powershell
Set-Location D:\jianlan-repos\JLAIharnessos
& 'C:\Program Files\nodejs\node.exe' scripts/ci/javaSessionFallbackProbe.mjs `
    --json=reports/ci/java-session-fallback-probe-20261225.json
```

- 只用 Node 内置模块，无第三方依赖；**不启动 Spring、不连库**。
- 退出码：`0` = 断言全绿且负样本全红；`1` = 任一断言红或负样本没被判红。
- 证据 JSON：`reports/ci/java-session-fallback-probe-20261225.json`（含每条断言的证据行号与负样本逐条结果）。

## 3 断言集与实测结果

| # | 断言 | 判据 | 本轮实测 |
| --- | --- | --- | --- |
| A1 | 会话策略为 STATELESS | `SecurityConfig` 出现 `SessionCreationPolicy.STATELESS` | ✓ |
| A2 | 不得出现 ALWAYS / IF_REQUIRED | 同上文件无 `ALWAYS`/`IF_REQUIRED` | ✓ |
| A3 | 认证只来自 `Authorization: Bearer` | JWT 过滤器读 `getHeader("Authorization")` + `startsWith("Bearer ")` | ✓ |
| A4 | 认证装配文件不得读 Cookie/会话 | `setAuthentication(` 所在文件与 Cookie/会话 token 求交为空 | ✓（装配点 1 个） |
| A5 | 全量源码零 Cookie/会话读取 | 递归扫 `services-java/jlmedaios-monolith/src/main/java` 全部 `.java` | ✓（655 个文件，0 命中） |
| A6 | 废弃拦截器是空壳且未注册 | `AuthInterceptor.preHandle` 仅 `return true`、无 `setAuthentication`；`WebConfig` 未 `addInterceptor(authInterceptor)` | ✓ |
| A7 | 受保护路径必须有认证 | `SecurityConfig` 含 `requestMatchers("/api/**").authenticated()` | ✓ |

**结论（源码事实层面）**：monolith 是 `STATELESS` + 仅 `Authorization: Bearer` 的鉴权栈；
没有 Cookie 会话兜底，也没有"看起来空、其实兜底"的旁路（废弃拦截器未注册且空实现）。
因此不带 Bearer 的请求即使带着 `JSESSIONID`，也拿不到 `Authentication`，会停在
`/api/**` 的 `authenticated()` 上被拒。

## 4 负样本（证明断言不是空转）

探针在系统临时目录造一份**故意会兜底**的实现：`SessionCreationPolicy.ALWAYS`
+ `request.getCookies()` 里找 `JSESSIONID` + `request.getSession(false)` 恢复认证
+ 拦截器里 `setAuthentication` 且被注册。同一套断言跑它，**7/7 全部判红**：

```
[java-session] 负样本全红=true（断言 7/7 判红）
```

夹具在临时目录创建并在 `finally` 里删除，**不落进仓库**、不污染工作树。
如果哪天这套断言被改成"怎么写都绿"，负样本这一关会先失败，整体 `verdict=FAIL`。

## 5 已知盲区（不遮掩）

- **运行态未取证**：`jlmedaios-monolith/pom.xml` 的 `java.version` 为 **21**，本机只装了 JDK17
  （`C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot`）。没有 JDK21 就编不出、跑不了 monolith 的
  MockMvc / 集成测试，所以本轮 `runtime.verdict = NOT_EXECUTED`，**没有**一条"实测 401"的运行态证据。
  这条盲区在证据 JSON 里有独立字段，不写在断言里冒充通过。
- 静态断言只能证明"源码里没有兜底实现"，不能证明"运行时没有任何框架层默认行为"。要闭环，
  需要装 JDK21 后补一个 `MockMvc` 用例：只带 `Cookie: JSESSIONID=...`、不带 `Authorization`，
  断言受保护端点返回 401/403。该用例的设计已写在本文件 §6，等环境到位即可落地。

## 6 待补的运行态用例（设计，未落地）

```java
// 放在 services-java/jlmedaios-monolith/src/test/java/.../SessionFallbackTest.java
// 前提：JDK21（pom java.version=21）
mockMvc.perform(get("/api/patient/profile").cookie(new Cookie("JSESSIONID", "any")))
        .andExpect(status().isUnauthorized());   // 只带 Cookie 必须被拒
mockMvc.perform(get("/api/patient/profile"))
        .andExpect(status().isUnauthorized());   // 裸请求必须被拒
```

三条断言缺一不可：只带 Cookie → 拒；裸请求 → 拒；带合法 Bearer → 200。
第 9 批在 BFF 侧就是按这三条做的（`reports/ci/cookie-fallback-probe-20261223.json`）。

## 7 与 BFF 侧结论的关系

| 侧 | 结论 | 证据 |
| --- | --- | --- |
| BFF（TS） | 无 Cookie 兜底：带 Cookie 裸请求与完全裸请求判定一致 | `reports/ci/cookie-fallback-probe-20261223.json` |
| monolith（Java） | 源码事实层面无 Cookie 兜底（STATELESS + 仅 Bearer），**运行态未取证** | `reports/ci/java-session-fallback-probe-20261225.json` |

两边的"无兜底"含义一致：**迁移到统一请求层的页面必须显式带 Bearer**，
不存在"靠后端会话省事"的路线；这也是第 8/9/10 批持续把 raw fetch 迁进 `@/api/client` 的前提。
