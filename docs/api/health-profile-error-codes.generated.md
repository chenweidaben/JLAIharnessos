# 健康画像错误码三侧贯通对应表（自动生成，禁止手改）

> 生成命令：`bun run scripts/ci/healthProfileErrorCodeMatrix.ts --write`；校验：`--check`。
> 后端枚举取自 `HEALTH_PROFILE_SOURCE_ERROR_CODES`，失败语义取自运行时 `classifyProfileReadFailure` 实算。

| 后端错误码 | 出现阶段 | 读取期 reason | HTTP | 业务码 | 前端落点 |
| --- | --- | --- | --- | --- | --- |
| `TEST_DATABASE_URL_MISSING` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `INVALID_CONNECTION_STRING` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `FORBIDDEN_DATABASE` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `TEST_DATABASE_MUST_BE_JL_S10_IT` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `NON_LOOPBACK_HOST` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `ENV_IDENTICAL_TO_TEST_URL` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `WRITE_STATEMENT_BLOCKED` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `WRITE_STATEMENT_RECORDED` | assembly | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `PROFILE_READ_TIMEOUT` | read | TIMEOUT | 503 | SERVICE_NOT_READY | SERVICE_NOT_READY |
| `PROFILE_READ_CONNECTION` | read | CONNECTION | 503 | SERVICE_NOT_READY | SERVICE_NOT_READY |
| `PROFILE_READ_QUERY` | read | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |
| `PROFILE_READ_LIMIT_EXCEEDED` | read | TRUNCATED | 500 | INTERNAL_ERROR | TRUNCATED |
| `PROFILE_READ_CLOSE` | read | CLOSE | 503 | SERVICE_NOT_READY | SERVICE_NOT_READY |
| `PROFILE_READ_SOURCE_CLOSED` | read | SOURCE_CLOSED | 503 | SERVICE_NOT_READY | SERVICE_NOT_READY |
| `SOURCE_NOT_CONFIGURED` | assembly+read | CONNECTION | 503 | SERVICE_NOT_READY | SERVICE_NOT_READY |
| `SOURCE_NOT_IMPLEMENTED` | read | QUERY | 500 | INTERNAL_ERROR | UNKNOWN |

仅由 HTTP 层产生的前端码（不在后端枚举内，分支字面已棘轮）：

| 前端原因 | 触发条件（源码字面） | 说明 |
| --- | --- | --- |
| PERMISSION_DENIED | `status === 401 || status === 403 || code === ApiErrorCode.UNAUTHORIZED` | 401/403、40100/40101/40300：权限不足或会话失效（BFF 422/403 之外的鉴权口） |
| NO_ENTRIES | `status === 404 || code === ApiErrorCode.NOT_FOUND` | 404/40400：服务端明确「无该患者条目」，不以空快照兜底 |
| NETWORK | `status === undefined` | 无 HTTP 状态：请求未抵达服务端（网络异常 / 超时 / 中断） |
