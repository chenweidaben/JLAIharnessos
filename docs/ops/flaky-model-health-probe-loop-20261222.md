# flaky 修复：`modelHealthProbe` 定时循环用例的墙钟依赖（r81/S62 第 6 批）

> 范围：只处理一条用例——`tests/unit/bff/agents/modelHealthProbe.test.ts` 的
> `startProbeLoop - 定时循环 > 重复启动先停旧循环，旧探针不再被调用`。
> 本文记录：症状 → 定性证据 → 根因 → 确定性修复 → 复核读数 → 明确没做什么。

## 1. 症状（首轮全量门禁的唯一红例）

`reports/gate-runs/gate-all-20261222-1415.json`：`FAIL｜steps=34 pass=21 fail=1 blocked=3 skipped=9`，耗时 1200.3s。
`reports/gate-c6.log`：`unit-full FAIL exit=1 476.5s`，`files=2318/2318 tests=18613 pass=18612 fail=1`，失败发生在第 2/24 分片（100 个测试文件同进程，`1024 pass / 1 fail`）：

```
(fail) startProbeLoop - 定时循环 > 重复启动先停旧循环，旧探针不再被调用 [110.00ms]
```

门禁其余部分**全部正常**：`gate-1..gate-17` 全绿（含新接的 `gate-17 历史 API 前缀字面量门禁`）、
`profile-fuzz-evidence` PASS、`lint-baseline` PASS；9 个 skipped 是 unit-full 判红后的下游 fail-fast。

## 2. 定性（先拿证据，不先改断言）

| 轮次 | 条件 | 结果 |
|---|---|---|
| 顺序 10 轮 | 单文件、机器空闲（空闲内存 608MB） | **10/10 绿** |
| 2 轮 | 门禁同并发：第 2/24 分片的 100 个文件同进程 | **2/2 绿**（1025 pass / 0 fail） |
| 6 轮并发 | 6 个 `bun test` 进程同时跑同一文件（人为制造 CPU/IO 争用） | **1/6 红**，失败的正是同一条用例 |

**关键细节**：负载下复现的失败**不是**原先以为的那一行。断言是：

```
266 |  expect(probeFn1.mock.calls.length).toBeLessThanOrEqual(2);
267 |  expect(probeFn2.mock.calls.length).toBeGreaterThanOrEqual(2);   ← error
      Expected: >= 2   Received: 1
```

即：旧循环该冻结那条（266 行）没红，红的是「新循环在 `sleep(60)` 里至少 tick 2 次」（267 行）——机器一忙，
20ms 定时器在 60ms 窗口里只跑出 1 次。所以这不是「重复启动没停旧循环」的产品缺陷，而是**用例用墙钟推测 tick 次数**。

## 3. 根因

用例把**调度时序**当成被测语义：`sleep(30)` / `sleep(60)` 之后断言 `<=2` / `>=2`。这两个界都依赖
「宿主在 N 毫秒内恰好跑了若干次定时器」。门禁里 100 个测试文件同进程、空闲内存一度只剩数百兆，
`setTimeout/setInterval` 的到点顺序与延迟都会被拉长，断言随之漂移。结论：**flaky 源自测试假设，不源自产品**。

## 4. 修复（确定化，不是放宽）

`src/bff/agents/modelHealthProbe.ts`：把调度器做成注入面。

- 新增 `ProbeLoopScheduler`（`setInterval` / `clearInterval`）与 `ProbeIntervalHandle`；
- `startProbeLoop(registry, intervalSec, probeFn, cardIds?, scheduler?)` 多一个**可选**调度器参数，缺省仍用全局定时器（生产行为不变）；
- `stopLoop()` 用与创建句柄同源的清除函数（`_clearTimer`），`_resetProbeLoop()` 复位到默认调度器。

`tests/unit/bff/agents/modelHealthProbe.test.ts`：四条循环用例全部改为手动推进 tick（`makeFakeScheduler()`），
断言从区间改为**精确次数**，且不再有任何 `sleep`：

| 用例 | 旧断言 | 新断言 |
|---|---|---|
| 按间隔调用、stop 后不再调用 | `>=3` 且 `<=12`（120ms） | tick 5 次 → 调用 **恰好 5** 次；stop 后再 tick 3 次 → 仍 **5**；并断言 `armedIntervals=[20]`（0.02s→20ms 换算）、活跃定时器数 1→0 |
| 抛错不中断循环 | `>=2`（80ms） | tick 2 次 → 恰好 2；微任务刷完断言 `lastError` 含「探针执行异常」「probe boom」；再 tick 1 次 → 3 |
| 只遍历 active/shadow/standby | 含/不含（80ms） | tick 2 次 → `probedIds` 恰为 `['probe-001','probe-001']`，不含 `draft-001` |
| 重复启动先停旧循环 | 旧 `<=2`、新 `>=2`（30/60ms） | 旧循环 tick 2 次 → 启动新循环后活跃定时器数为 1 → 再 tick 3 次 → 旧探针**冻结在 2**、新探针**恰好 3** |

新断言比旧断言更严（精确值 vs 区间），**没有**把 `<=2` 改成 `<=3`、**没有**加 `sleep` 硬等、**没有**加 retry。

## 5. 复核（修完全部实跑）

| 条件 | 结果 |
|---|---|
| 单文件顺序 12 轮 | **12/12 绿** |
| 6 进程并发 × 2 批（即修复前 1/6 判红的同一窗口） | **6/6 + 6/6 全绿** |
| 第 2/24 分片（100 文件同进程）× 2 轮 | **1025 pass / 0 fail** 两轮一致 |
| 根 `tsc --noEmit` | exit 0 |
| 第二轮全量 `gate:all` | 见 `reports/gate-runs/` 最新摘要与 `reports/patrol/patrol-20261222-r81-s62-c6-…md` 门禁区块 |

## 6. 明确没做什么

- 未放宽任何断言（恰恰相反，改为精确值）；未调阈值、未加 `gateBaseline` 豁免、未加 `retry`/`skip`。
- 未改产品语义：`startProbeLoop` 默认仍是全局 `setInterval`，第五参数可选，现有调用点无需改动。
- 未把「复现不了」当成结论：单文件 10 轮与同分片 2 轮都绿，故另做 6 进程并发压测才复现出红；两者都如实记录，没有用一次绿认定 flaky 已消失。
