# 画像读路径「并发闸 + 熔断」联合压测基线（s38-v1）

- 编号：S38-C1（r57）
- 采集脚本：`scripts/perf/healthProfileConcurrencyBench.ts`
- 基线文件：`reports/perf/health-profile-concurrency-baseline.json`
- 采集时刻：2026-12-14T03:15:09.349Z（UTC，即本地 11:15）
- 平台：`win32 / x64`（本机基线机；换平台必须在该平台 `--write` 重采并同步改本文件）

## 1. 压的是什么

| 维度 | 取值 | 说明 |
| --- | --- | --- |
| 并发阶梯 | 1 / 2 / 4 / 8 | 全部 ≤ `PROFILE_READ_CONCURRENCY_HARD_MAX=8`；越界配置会被钳回默认 2 |
| 熔断模式 | `off` / `on` | 默认 off；on 时阈值 3、冷却 60s（时钟注入，冷却用跳时钟推进） |
| 装配 | 熔断外层 + 闸内层 | 与路由 `withReadGuards()` 同序：`breakerHealthProfileSourcePort(gateHealthProfileSourcePort(port))` |
| 上游 | `127.0.0.1:0` mock FHIR 网关 | 只打 loopback、零出网；`/Patient/p-ok` 约 2ms 返回小 Bundle，`/Patient/p-fail` 返回 503 |
| 每批 | `limit` 个同步发起的读 | 热身 2 批、测量 6 批；批内恰好打满槽位，不引入排队等待 |

每组除计时外还跑一段**过载突发**：同步发起 `limit × 2` 个读。闸容量恒 0（`PROFILE_READ_QUEUE_CAPACITY=0`），
因此必然是 `limit` 个进入、`limit` 个 `[BUSY]` 立即拒绝——这是确定性结果，不是概率事件。

## 2. 三条硬不变量（脚本现场断言，任何一条失败即非 0 退出）

1. **闸峰值在途 = 上限且不越界**：`gate.peakActive === limit` 且 `peakActive <= maxConcurrent`；
2. **队列恒 0**：`queued === 0`、`peakQueued === 0`、`queueCapacity === 0`（不允许把背压改成排队尾巴）；
3. **熔断冷却期零请求**：打开后冷却期再发 `limit` 次读，mock 网关请求数增量必须为 0，且全部以 `[BREAKER_OPEN]` 拒绝；
   跳时钟越过冷却后**恰好 1 次**探测成功并闭合，`breakerHalfOpenSuccess += 1`、`breakerOpenCount` 不重复计数。
   `off` 组两个计数恒 0。

## 3. 阈值口径（变动必须改本节）

- 延迟：`max(基线 × 3, 基线 + 1ms)`，与构建基线（`reports/perf/health-profile-build-baseline.md`）**同一把尺子**。
  2ms 级 mock 延迟上调度抖动与 JIT 抖动可能到 2×；算法级回退（无界排队、串行化、重复解析）通常 5–10× 起，3× 抓数量级回归。
- 吞吐：`基线 ÷ 3` 作为下限（与「延迟 3× 变慢」等价）。
- 过载 BUSY 拒绝率：容量 0 的闸上确定性为 0.5；比例量不适用 ×3，阈值只取宽限分支 `基线 + 5pp`（上限 100%），
  用于防「闸被改成排队或放大上限」；另有三条硬不变量做逐字校验（拒绝数必须恰好等于 `limit`）。
- `CI=1` 时只跳过计时/吞吐比对；schema、平台、三条不变量断言**照常执行**，阈值不失效。

## 4. 本轮实测（基线数字，平台 win32/x64）

| 组 | 成功样本 | P50 (ms) | P95 (ms) | 吞吐 (/s) | 过载 BUSY | 峰值在途 |
| --- | --- | --- | --- | --- | --- | --- |
| off-c1 | 6 | 15.326 | 16.245 | 64.3 | 1/2 | 1 |
| off-c2 | 12 | 14.729 | 16.434 | 130.14 | 2/4 | 2 |
| off-c4 | 24 | 15.208 | 16.083 | 257.77 | 4/8 | 4 |
| off-c8 | 48 | 14.651 | 16.299 | 522.88 | 8/16 | 8 |
| on-c1 | 6 | 15.67 | 16.319 | 63.67 | 1/2 | 1 |
| on-c2 | 12 | 15.389 | 16.016 | 128.21 | 2/4 | 2 |
| on-c4 | 24 | 15.498 | 16.052 | 258.26 | 4/8 | 4 |
| on-c8 | 48 | 15.653 | 16.494 | 510.5 | 8/16 | 8 |

观察：吞吐随上限近线性放大（64 → 130 → 258 → 522/s），说明闸确实在放行并行而非串行化；`on` 组与 `off` 组
在成功路径上延迟同级（熔断关闭态零额外开销）。P50 ≈ 15ms 主要是本机 loopback HTTP 往返 + fetch 开销，
不是画像构建耗时（构建微基准见 `health-profile-build-baseline.md`，P50 0.037ms）。

## 5. 复跑方式

```powershell
Set-Location D:\jianlan-repos\JLAIharnessos
& 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/perf/healthProfileConcurrencyBench.ts --assert
$env:CI='1'; & 'C:\Users\lenovo\.bun\bin\bun.exe' run scripts/perf/healthProfileConcurrencyBench.ts --assert
```

本脚本不进 CI 的计时 step（与构建基线一致）；CI 里跑 `CI=1` 形态只验证 schema / 平台 / 不变量。
